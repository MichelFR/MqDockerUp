import {EventEmitter} from "events";

describe("self-update discovery handoff on MQTT reconnect", () => {
  const original = process.env.MQDOCKERUP_PREDECESSOR_ID;
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    if (original === undefined) delete process.env.MQDOCKERUP_PREDECESSOR_ID;
    else process.env.MQDOCKERUP_PREDECESSOR_ID = original;
  });

  test.each([
    ["a".repeat(64), "normal"], ["invalid", "normal"], ["", "normal"],
    ["a".repeat(64), "database"], ["a".repeat(64), "inspect"], ["a".repeat(64), "stale"],
    ["a".repeat(64), "ready"], ["a".repeat(64), "observer"],
    ["a".repeat(64), "sweep"], ["a".repeat(64), "report"],
    ["", "rollback"], ["", "ignored successor"],
  ])("handles predecessor %s (%s) without deleting retained discovery", async (id, failure) => {
    process.env.MQDOCKERUP_PREDECESSOR_ID = id;
    jest.useFakeTimers();
    const handlers: Record<string, (...args: any[]) => any> = {};
    const signals: Record<string, (...args: any[]) => any> = {};
    const client = {connected: true, on: jest.fn((event, callback) => { handlers[event] = callback; }),
      subscribe: jest.fn((topics, callback) => callback(id === "" && !["rollback", "ignored successor"].includes(failure) ? new Error("denied") : null, [{qos: id === "invalid" ? 128 : 0}])),
      end: jest.fn((force, options, callback) => callback())};
    const database = {deleteContainer: jest.fn().mockResolvedValue(undefined), getContainers: jest.fn((callback) => callback(null, [{id: "failed-replacement", name: "mqdockerup"}]))};
    if (failure === "database") database.deleteContainer.mockRejectedValue(new Error("database locked"));
    const self = {predecessorVariable: "MQDOCKERUP_PREDECESSOR_ID", handoffContainerId: id, getContainerId: () => "b".repeat(64), markReady: jest.fn(), clearReady: jest.fn(), finishHandoff: jest.fn().mockResolvedValue(undefined)};
    if (failure === "ready") self.markReady.mockImplementation(() => { throw new Error("read-only data"); });
    if (failure === "observer") self.finishHandoff.mockRejectedValue(new Error("Docker unavailable"));
    if (failure === "report") self.finishHandoff.mockImplementation(async (docker: any, report: () => Promise<void>) => report());
    const events = new EventEmitter();
    const homeassistant = {resetPublishCache: jest.fn(), publishAvailability: jest.fn(), removeContainer: jest.fn(), publishAbortUpdateMessage: jest.fn(), publishUpdateProgressMessage: jest.fn(), publishConfigMessages: jest.fn(), publishContainerMessages: jest.fn(), publishImageUpdateMessage: jest.fn()};
    const replacement = {Id: "b".repeat(64), Name: "/mqdockerup"};
    const config = {mqtt: {topic: "test", connectionUri: "mqtt://test"}, main: {containerCheckOnChanges: true}, logs: {level: "info"}, ignore: {containers: "*", updates: "*"}};
    if (["rollback", "sweep", "ignored successor"].includes(failure)) config.ignore.containers = "";
    jest.spyOn(process, "on").mockImplementation((event: any, callback: any) => {signals[event] = callback; return process;});
    jest.spyOn(process, "exit").mockImplementation(() => undefined as never);
    jest.isolateModules(() => {
      jest.doMock("mqtt", () => ({connect: () => client}));
      jest.doMock("../src/services/ConfigService", () => ({__esModule: true, default: {getConfig: () => config, autoParseEnvVariable: (value: any) => value}}));
      jest.doMock("../src/services/LoggerService", () => ({__esModule: true, default: {info: jest.fn(), warn: jest.fn(), verbose: jest.fn(), error: jest.fn()}}));
      jest.doMock("../src/services/DatabaseService", () => ({__esModule: true, default: database}));
      jest.doMock("../src/services/HomeassistantService", () => ({__esModule: true, default: homeassistant}));
      jest.doMock("../src/services/DockerService", () => ({__esModule: true, default: {events, listenToDockerEvents: jest.fn(), updatingContainers: [id, "other"], listContainers: jest.fn().mockImplementation(async () => { if (failure === "sweep") throw new Error("Docker busy"); return [replacement]; }),
        getMonitoredContainer: jest.fn((value) => value === "failed-replacement" ? Promise.resolve(null)
          : value === replacement.Id ? Promise.resolve(failure === "ignored successor" ? null : replacement) : Promise.reject(new Error("not found"))),
        docker: {getContainer: jest.fn((value) => ({inspect: jest.fn().mockImplementation(async () => {
          if (failure === "stale" && value === id) throw {statusCode: 404};
          if (failure === "inspect" && value === replacement.Id) throw new Error("inspect unavailable");
          return replacement;
        })}))}}}));
      jest.doMock("../src/services/TimeService", () => ({__esModule: true, default: {parseDuration: () => 300000, formatDuration: () => "5 minutes"}}));
      jest.doMock("../src/services/SelfUpdateService", () => ({__esModule: true, default: self}));
      jest.doMock("../src/services/MigrationService", () => ({__esModule: true, default: {runStartupMigrations: jest.fn()}}));
      require("../src/index");
    });
    events.emit("destroy", {containerId: id, containerName: "old"});
    await jest.advanceTimersByTimeAsync(2000);
    await handlers.connect();
    expect(database.deleteContainer).toHaveBeenCalledTimes((id.length === 64 && failure !== "stale") || ["rollback", "ignored successor"].includes(failure) ? 1 : 0);
    if (id.length === 64 && failure !== "stale") expect(database.deleteContainer).toHaveBeenCalledWith(id);
    if (["rollback", "ignored successor"].includes(failure)) expect(database.deleteContainer).toHaveBeenCalledWith("failed-replacement");
    expect(homeassistant.removeContainer).not.toHaveBeenCalled();
    expect(client.subscribe).toHaveBeenCalled();
    expect(self.markReady).toHaveBeenCalledTimes(id.length === 64 || ["rollback", "ignored successor"].includes(failure) ? 1 : 0);
    expect(homeassistant.publishUpdateProgressMessage).toHaveBeenCalledTimes(id.length === 64 && !["inspect", "stale"].includes(failure) ? 1 : 0);
    expect(process.env.MQDOCKERUP_PREDECESSOR_ID).toBeUndefined();
    if (failure === "normal" && id.length === 64) {
      await handlers.connect();
      expect(database.deleteContainer).toHaveBeenCalledTimes(1);
      expect(homeassistant.publishUpdateProgressMessage).toHaveBeenCalledTimes(1);
      expect(self.finishHandoff).toHaveBeenCalledTimes(1);
    }
    if (failure === "rollback") {
      events.emit("destroy", {containerId: "failed-replacement", containerName: "mqdockerup"});
      await jest.advanceTimersByTimeAsync(2000);
      expect(homeassistant.removeContainer).not.toHaveBeenCalled();
      expect(database.deleteContainer).toHaveBeenCalledTimes(2);
    }
    if (failure === "ignored successor") {
      // An ignored container that took over the name must not keep the old entities.
      events.emit("destroy", {containerId: "failed-replacement", containerName: "mqdockerup"});
      await jest.advanceTimersByTimeAsync(2000);
      expect(homeassistant.removeContainer).toHaveBeenCalledWith(client, "failed-replacement");
    }
    if (failure === "report") {
      await jest.advanceTimersByTimeAsync(0);
      expect(homeassistant.publishAbortUpdateMessage).toHaveBeenCalledWith("b".repeat(64), client);
      expect(homeassistant.publishImageUpdateMessage).toHaveBeenCalledWith("b".repeat(64), client);
      homeassistant.publishAbortUpdateMessage.mockClear();
    }
    handlers.close();
    expect(self.clearReady).toHaveBeenCalledTimes(1);
    await signals.SIGTERM();
    expect(homeassistant.publishAbortUpdateMessage).toHaveBeenCalledTimes(1);
    expect(homeassistant.publishAbortUpdateMessage).toHaveBeenCalledWith("other", client);
  });
});
