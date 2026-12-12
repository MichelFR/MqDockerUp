import {EventEmitter} from "events";
import * as mqttPacket from "mqtt-packet";

/** Loads src/index with mocked services and returns the captured handlers. */
function loadIndex(dockerOverrides: Record<string, any> = {}, stored: {id: string; name: string}[] = [], mqttConfig: Record<string, any> = {}) {
  const handlers: Record<string, (...args: any[]) => any> = {};
  const signals: Record<string, (...args: any[]) => any> = {};
  const client = {connected: true, on: jest.fn((event, callback) => { handlers[event] = callback; }),
    subscribe: jest.fn(), end: jest.fn((force, options, callback) => callback())};
  const events = new EventEmitter();
  const homeassistant = {resetPublishCache: jest.fn(), publishAvailability: jest.fn(), removeContainer: jest.fn().mockResolvedValue(true),
    publishContainer: jest.fn(), publishAbortUpdateMessage: jest.fn(), publishConfigMessages: jest.fn(), publishContainerMessages: jest.fn(),
    publishImageUpdateMessages: jest.fn()};
  const docker = {
    events, listenToDockerEvents: jest.fn(), updatingContainers: [] as string[],
    getMonitoredContainer: jest.fn().mockResolvedValue({Id: "c1", Name: "/web"}),
    stopContainer: jest.fn().mockResolvedValue(undefined),
    listContainers: jest.fn().mockResolvedValue([]),
    docker: {getContainer: jest.fn()},
    ...dockerOverrides,
  };
  const logger = {info: jest.fn(), warn: jest.fn(), verbose: jest.fn(), error: jest.fn()};
  const connect: {options?: any} = {};
  const config = {mqtt: {topic: "test", connectionUri: "mqtt://test", ...mqttConfig}, main: {containerCheckOnChanges: true}, logs: {level: "info"}, ignore: {containers: "", updates: ""}};
  jest.spyOn(process, "on").mockImplementation((event: any, callback: any) => { signals[event] = callback; return process; });
  jest.spyOn(process, "exit").mockImplementation(() => undefined as never);
  jest.isolateModules(() => {
    jest.doMock("mqtt", () => ({connect: (uri: string, options: any) => { connect.options = options; return client; }}));
    jest.doMock("../src/services/ConfigService", () => ({__esModule: true, default: {getConfig: () => config, autoParseEnvVariable: (value: any) => value}}));
    jest.doMock("../src/services/LoggerService", () => ({__esModule: true, default: logger}));
    jest.doMock("../src/services/DatabaseService", () => ({__esModule: true, default: {getContainers: jest.fn((callback) => callback(null, stored)), deleteContainer: jest.fn()}}));
    jest.doMock("../src/services/HomeassistantService", () => ({__esModule: true, default: homeassistant}));
    jest.doMock("../src/services/DockerService", () => ({__esModule: true, default: docker}));
    jest.doMock("../src/services/TimeService", () => ({__esModule: true, default: {parseDuration: () => 300000, formatDuration: () => "5 minutes"}}));
    jest.doMock("../src/services/SelfUpdateService", () => ({__esModule: true, default: {predecessorVariable: "MQDOCKERUP_PREDECESSOR_ID", clearReady: jest.fn(), markReady: jest.fn(), finishHandoff: jest.fn().mockResolvedValue(undefined)}}));
    jest.doMock("../src/services/MigrationService", () => ({__esModule: true, default: {runStartupMigrations: jest.fn()}}));
    require("../src/index");
  });
  return {handlers, signals, events, homeassistant, docker, logger, connect};
}

describe("index MQTT commands and Docker event refreshes", () => {
  const original = process.env.MQDOCKERUP_PREDECESSOR_ID;
  beforeEach(() => { delete process.env.MQDOCKERUP_PREDECESSOR_ID; });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    if (original === undefined) delete process.env.MQDOCKERUP_PREDECESSOR_ID;
    else process.env.MQDOCKERUP_PREDECESSOR_ID = original;
  });

  test("a rejected command is logged, still refreshes, and does not reject the listener", async () => {
    const error = Object.assign(new Error("container already stopped"), {statusCode: 304});
    const {handlers, homeassistant, docker, logger} = loadIndex({stopContainer: jest.fn().mockRejectedValue(error)});

    await expect(handlers.message("test/stop", Buffer.from(JSON.stringify({containerId: "c1"})))).resolves.toBeUndefined();

    expect(docker.stopContainer).toHaveBeenCalledWith("c1");
    expect(logger.error).toHaveBeenCalledWith("Failed to stop container c1:", error);
    expect(homeassistant.publishContainer).toHaveBeenCalledWith(expect.anything(), {Id: "c1", Name: "/web"});
    expect(process.exit).not.toHaveBeenCalled();
  });

  test("a rename event for a container being updated does not clear its entities (#682)", async () => {
    jest.useFakeTimers();
    const {events, homeassistant, docker} = loadIndex();
    docker.updatingContainers.push("old");

    events.emit("rename", {containerId: "old", containerName: "web_mqdockerup_old"});
    await jest.advanceTimersByTimeAsync(2000);

    expect(homeassistant.removeContainer).not.toHaveBeenCalled();
    expect(homeassistant.publishContainer).not.toHaveBeenCalled();
    expect(docker.getMonitoredContainer).not.toHaveBeenCalled();
  });

  test("a rename event outside an update still moves the topics", async () => {
    jest.useFakeTimers();
    const {events, homeassistant} = loadIndex();

    events.emit("rename", {containerId: "c1", containerName: "web"});
    await jest.advanceTimersByTimeAsync(2000);

    expect(homeassistant.removeContainer).toHaveBeenCalledWith(expect.anything(), "c1");
    expect(homeassistant.publishContainer).toHaveBeenCalled();
  });

  test("a sweep during an update keeps the entities of the container being replaced (#682)", async () => {
    jest.useFakeTimers();
    // The old container carries the ignored backup name; the replacement does not exist yet.
    const {handlers, homeassistant, docker} = loadIndex({}, [{id: "old", name: "web"}]);
    docker.updatingContainers.push("old");

    await handlers.connect();

    expect(docker.listContainers).toHaveBeenCalled();
    expect(homeassistant.removeContainer).not.toHaveBeenCalled();
  });

  test("a container stranded under its backup name by an interrupted update keeps its entities", async () => {
    jest.useFakeTimers();
    const inspect = jest.fn().mockResolvedValue({Id: "old", Name: "/web_mqdockerup_old"});
    const {handlers, homeassistant, logger} = loadIndex({docker: {getContainer: jest.fn(() => ({inspect}))}}, [{id: "old", name: "web"}]);

    await handlers.connect();

    expect(homeassistant.removeContainer).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("docker rename web_mqdockerup_old web"));
  });

  test("a vanished container is still removed by the sweep", async () => {
    jest.useFakeTimers();
    const inspect = jest.fn().mockRejectedValue(Object.assign(new Error("no such container"), {statusCode: 404}));
    const {handlers, homeassistant} = loadIndex({docker: {getContainer: jest.fn(() => ({inspect}))}}, [{id: "gone", name: "web"}]);

    await handlers.connect();

    expect(homeassistant.removeContainer).toHaveBeenCalledWith(expect.anything(), "gone");
  });

  test.each([
    ["an empty username", {username: "", password: ""}],
    ["a missing username", {username: undefined, password: "secret"}],
  ])("%s connects anonymously without a password", (_label, credentials) => {
    const {connect} = loadIndex({}, [], credentials);

    expect(connect.options.username).toBeUndefined();
    expect(connect.options.password).toBeUndefined();
    // mqtt-packet refuses a CONNECT with a password but no username.
    for (const protocolVersion of [4, 5]) {
      expect(() => mqttPacket.generate({cmd: "connect", protocolVersion, clientId: "x", ...connect.options})).not.toThrow();
    }
  });

  test("a username is sent together with its password", () => {
    const {connect} = loadIndex({}, [], {username: "ha", password: "secret"});

    expect(connect.options).toEqual(expect.objectContaining({username: "ha", password: "secret"}));
  });
});
