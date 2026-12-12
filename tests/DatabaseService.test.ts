import fs from "fs";
import os from "os";
import path from "path";

const mockLogger = { info: jest.fn(), error: jest.fn() };
jest.mock("../src/services/LoggerService", () => ({
  __esModule: true,
  get default() {
    return mockLogger;
  },
}));

const FIXTURE = path.join(__dirname, "fixtures", "better-sqlite3-database.db");

/**
 * DatabaseService opens ./data/database.db relative to the working directory
 * when the module loads, so each test loads a fresh copy inside a temp dir.
 */
function loadService(dir: string) {
  process.chdir(dir);
  let service: any;
  jest.isolateModules(() => {
    service = require("../src/services/DatabaseService").default;
  });
  return service;
}

/** Turns a callback-style DatabaseService getter into a promise. */
function viaCallback(fn: (cb: Function) => unknown): Promise<{ err: any; result: any }> {
  return new Promise((resolve) => fn((err: any, result: any) => resolve({ err, result })));
}

describe("DatabaseService (node:sqlite)", () => {
  const originalCwd = process.cwd();
  let tmpDir: string;
  let db: any;

  beforeEach(() => {
    jest.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mqdockerup-db-"));
  });

  afterEach(async () => {
    if (db?.db?.isOpen) {
      await db.close();
    }
    db = undefined;
    process.chdir(originalCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("fresh database", () => {
    beforeEach(() => {
      db = loadService(tmpDir);
    });

    it("creates ./data/database.db with the expected tables on load", () => {
      expect(fs.existsSync(path.join(tmpDir, "data", "database.db"))).toBe(true);
      const tables = db.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((row: any) => row.name);
      expect(tables).toEqual(expect.arrayContaining(["containers", "meta", "topics"]));
      expect(mockLogger.info).toHaveBeenCalledWith("Database initialized successfully");
      expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it("waits up to 5 s on a locked database like better-sqlite3 did", () => {
      expect(db.db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    });

    it("init is idempotent", () => {
      db.init();
      expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it("adds, replaces, reads and checks containers", async () => {
      await db.addContainer("c1", "web", "nginx", "1.27");
      await db.addContainer("c2", "db", "postgres", "latest");
      await db.addContainer("c1", "web", "nginx", "1.28");

      const { err, result } = await viaCallback((cb) => db.getContainer("c1", cb));
      expect(err).toBeNull();
      expect(result).toStrictEqual({ id: "c1", name: "web", image: "nginx", tag: "1.28" });

      const all = await viaCallback((cb) => db.getContainers(cb));
      expect(all.err).toBeNull();
      // INSERT OR REPLACE re-inserts the row, so compare without relying on order.
      expect(all.result).toHaveLength(2);
      expect(all.result).toEqual(expect.arrayContaining([
        { id: "c1", name: "web", image: "nginx", tag: "1.28" },
        { id: "c2", name: "db", image: "postgres", tag: "latest" },
      ]));

      await expect(db.containerExists("c1")).resolves.toBe(true);
      await expect(db.containerExists("missing")).resolves.toBe(false);
    });

    it("returns plain objects (not null-prototype rows)", async () => {
      await db.addContainer("c1", "web", "nginx", "latest");
      await db.addTopic("t1", "c1");

      const { result: container } = await viaCallback((cb) => db.getContainer("c1", cb));
      const { result: containers } = await viaCallback((cb) => db.getContainers(cb));
      const { result: topics } = await viaCallback((cb) => db.getTopics("c1", cb));
      for (const row of [container, containers[0], topics[0], db.getAllTopics()[0]]) {
        expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
      }
    });

    it("passes undefined to the callback for an unknown container", async () => {
      const { err, result } = await viaCallback((cb) => db.getContainer("missing", cb));
      expect(err).toBeNull();
      expect(result).toBeUndefined();
    });

    it("stores topics per container with auto-increment ids", async () => {
      await db.addTopic("a/config", "c1");
      await db.addTopic("b/config", "c1");
      await db.addTopic("c/config", "c2");

      const { err, result } = await viaCallback((cb) => db.getTopics("c1", cb));
      expect(err).toBeNull();
      expect(result).toStrictEqual([
        { id: 1, topic: "a/config", containerId: "c1" },
        { id: 2, topic: "b/config", containerId: "c1" },
      ]);
      expect(db.getAllTopics()).toStrictEqual([
        { id: 1, topic: "a/config", containerId: "c1" },
        { id: 2, topic: "b/config", containerId: "c1" },
        { id: 3, topic: "c/config", containerId: "c2" },
      ]);
    });

    it("returns an empty list when there are no rows", async () => {
      expect(db.getAllTopics()).toEqual([]);
      expect((await viaCallback((cb) => db.getContainers(cb))).result).toEqual([]);
      expect((await viaCallback((cb) => db.getTopics("c1", cb))).result).toEqual([]);
    });

    it("deletes a container together with its topics only", async () => {
      await db.addContainer("c1", "web", "nginx", "latest");
      await db.addContainer("c2", "db", "postgres", "latest");
      await db.addTopic("a/config", "c1");
      await db.addTopic("b/config", "c2");

      await db.deleteContainer("c1");

      await expect(db.containerExists("c1")).resolves.toBe(false);
      await expect(db.containerExists("c2")).resolves.toBe(true);
      expect(db.getAllTopics()).toStrictEqual([{ id: 2, topic: "b/config", containerId: "c2" }]);
    });

    it("deletes a single topic and keeps the container", async () => {
      await db.addContainer("c1", "web", "nginx", "latest");
      await db.addTopic("undefined/sensor/web/docker_id/config", "c1");
      await db.addTopic("homeassistant/sensor/web/docker_id/config", "c1");

      db.deleteTopic("undefined/sensor/web/docker_id/config");

      await expect(db.containerExists("c1")).resolves.toBe(true);
      expect(db.getAllTopics()).toStrictEqual([{ id: 2, topic: "homeassistant/sensor/web/docker_id/config", containerId: "c1" }]);
    });

    it("reads and overwrites meta values", () => {
      expect(db.getMeta("flag")).toBeUndefined();
      db.setMeta("flag", "done");
      expect(db.getMeta("flag")).toBe("done");
      db.setMeta("flag", "again");
      expect(db.getMeta("flag")).toBe("again");
    });

    // node:sqlite errors come from Node's realm, not Jest's sandbox, so
    // toBeInstanceOf(Error) would fail; match on the error shape instead.
    const anError = expect.objectContaining({ message: expect.any(String) });

    it("closes the connection and reports errors through the callbacks afterwards", async () => {
      await db.close();
      expect(mockLogger.info).toHaveBeenCalledWith("Closed the database connection.");

      const containers = await viaCallback((cb) => db.getContainers(cb));
      expect(containers.err).toEqual(anError);
      expect(containers.result).toBeNull();

      const container = await viaCallback((cb) => db.getContainer("c1", cb));
      expect(container.err).toEqual(anError);
      expect(container.result).toBeNull();

      const topics = await viaCallback((cb) => db.getTopics("c1", cb));
      expect(topics.err).toEqual(anError);
      expect(topics.result).toBeNull();

      await expect(db.containerExists("c1")).rejects.toEqual(anError);
      await expect(db.addContainer("c1", "web", "nginx", "latest")).rejects.toEqual(anError);

      // init logs the failure instead of throwing; a second close is a no-op.
      db.init();
      expect(mockLogger.error).toHaveBeenCalledTimes(1);
      mockLogger.info.mockClear();
      await db.close();
      expect(mockLogger.error).toHaveBeenCalledTimes(1);
      expect(mockLogger.info).not.toHaveBeenCalled();
    });

    it("persists data across reopening the file", async () => {
      await db.addContainer("c1", "web", "nginx", "latest");
      db.setMeta("flag", "done");
      await db.close();

      db = loadService(tmpDir);
      await expect(db.containerExists("c1")).resolves.toBe(true);
      expect(db.getMeta("flag")).toBe("done");
    });
  });

  describe("database created by better-sqlite3", () => {
    beforeEach(() => {
      fs.mkdirSync(path.join(tmpDir, "data"));
      fs.copyFileSync(FIXTURE, path.join(tmpDir, "data", "database.db"));
      db = loadService(tmpDir);
    });

    it("opens the existing file without errors", () => {
      expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it("reads the rows written by the old code", async () => {
      const { result } = await viaCallback((cb) => db.getContainers(cb));
      expect(result).toStrictEqual([
        { id: "abc123", name: "web", image: "nginx", tag: "1.27" },
        { id: "def456", name: "db", image: "postgres", tag: "latest" },
      ]);
      expect(db.getAllTopics()).toStrictEqual([
        { id: 1, topic: "homeassistant/sensor/web/version/config", containerId: "abc123" },
        { id: 2, topic: "homeassistant/update/web/update/config", containerId: "abc123" },
        { id: 3, topic: "homeassistant/sensor/db/version/config", containerId: "def456" },
      ]);
      expect(db.getMeta("legacyTopicCleanup")).toBe("done");
    });

    it("writes to the existing file and keeps the topic id sequence", async () => {
      await db.addContainer("ghi789", "cache", "redis", "7");
      await db.addTopic("homeassistant/sensor/cache/version/config", "ghi789");
      await db.deleteContainer("abc123");
      db.setMeta("other", "value");
      await db.close();

      db = loadService(tmpDir);
      await expect(db.containerExists("ghi789")).resolves.toBe(true);
      await expect(db.containerExists("abc123")).resolves.toBe(false);
      expect(db.getAllTopics()).toStrictEqual([
        { id: 3, topic: "homeassistant/sensor/db/version/config", containerId: "def456" },
        { id: 4, topic: "homeassistant/sensor/cache/version/config", containerId: "ghi789" },
      ]);
      expect(db.getMeta("other")).toBe("value");
    });
  });
});
