import logger from "../services/LoggerService";
import { DatabaseSync } from "node:sqlite";
import fs from "fs";

fs.mkdirSync("./data", { recursive: true });

/**
 * node:sqlite returns rows as null-prototype objects; copy them into plain
 * objects so callers get the same shape better-sqlite3 used to return.
 */
const toPlain = (row: any): any => (row === undefined ? undefined : { ...row });

export default class DatabaseService {
    // better-sqlite3 waited up to 5 s on a locked database; node:sqlite's
    // default is 0 (fail immediately with SQLITE_BUSY), so keep the old wait.
    static db: DatabaseSync = new DatabaseSync('./data/database.db', { timeout: 5000 });

    /**
     * Initializes the database.
     * Creates the tables if they don't exist.
     */
    static init() {
        try {
            logger.info('Connected to the database.');
            this.db.exec('CREATE TABLE IF NOT EXISTS containers(id TEXT PRIMARY KEY, name TEXT, image TEXT, tag TEXT)');
            this.db.exec('CREATE TABLE IF NOT EXISTS topics(id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT, containerId TEXT)');
            this.db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)');
            logger.info('Database initialized successfully');
        } catch (err: any) {
            logger.error(err.message);
        }
    }

    /**
     * Adds a container to the database.
     * @param id The container id
     * @param name The container name
     * @param image The container image
     * @param tag The container tag
     */
    public static async addContainer(id: string, name: string, image: string, tag: string) {
        this.db
            .prepare("INSERT OR REPLACE INTO containers(id, name, image, tag) VALUES(?, ?, ?, ?)")
            .run(id, name, image, tag);
    }

    /**
     * Adds a topic to the database.
     * @param topic The subscription topic
     * @param containerId The corresponding container id
     */
    public static async addTopic(topic: string, containerId: string) {
        this.db
            .prepare("INSERT INTO topics(topic, containerId) VALUES(?, ?)")
            .run(topic, containerId);
    }

    /**
     * Deletes a stored topic, whichever container it belongs to.
     * @param topic The topic
     */
    public static deleteTopic(topic: string) {
        this.db.prepare('DELETE FROM topics WHERE topic = ?').run(topic);
    }

    /**
     * Gets all stored topics across every container.
     * @return An array of { topic, containerId } rows.
     */
    public static getAllTopics(): any[] {
        return this.db.prepare('SELECT * FROM topics').all().map(toPlain);
    }

    /**
     * Reads a value from the key/value meta table (used for one-off migrations).
     * @param key The meta key
     * @return The stored value, or undefined if not set
     */
    public static getMeta(key: string): string | undefined {
        const row: any = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
        return row?.value;
    }

    /**
     * Writes a value to the key/value meta table.
     * @param key The meta key
     * @param value The value to store
     */
    public static setMeta(key: string, value: string) {
        this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)').run(key, value);
    }

    /**
     * Gets all containers from the database.
     * @param callback The callback function to call with the results
     */
    public static async getContainers(callback: Function) {
        try {
            const rows = this.db.prepare('SELECT * FROM containers').all().map(toPlain);
            callback(null, rows);
        } catch (err) {
            callback(err, null);
        }
    }

    /**
     * Gets a container from the database.
     * @param id The container id
     * @param callback The callback function to call with the results
     */
    public static async getContainer(id: string, callback: Function) {
        try {
            const row = toPlain(this.db.prepare('SELECT * FROM containers WHERE id = ?').get(id));
            callback(null, row);
        } catch (err) {
            callback(err, null);
        }
    }

    /**
     * Gets all topics for a container from the database.
     * @param containerId The container id
     * @param callback The callback function to call with the results
     */
    public static async getTopics(containerId: string, callback: Function) {
        try {
            const rows = this.db.prepare('SELECT * FROM topics WHERE containerId = ?').all(containerId).map(toPlain);
            callback(null, rows);
        } catch (err) {
            callback(err, null);
        }
    }

    /**
     * Checks if an container exists in the database.
     * @param id The container id
     * @return Promise<boolean>
     */
    public static containerExists(id: string): Promise<boolean> {
        return new Promise((resolve, reject) => {
            try {
                const container = this.db.prepare('SELECT * FROM containers WHERE id = ?').get(id);
                resolve(!!container);
            } catch (err) {
                reject(err);
            }
        });
    }

    /**
     * Deletes a container from the database.
     * @param id The container id
     */
    public static async deleteContainer(id: string) {
        this.db.prepare('DELETE FROM containers WHERE id = ?').run(id);
        this.db.prepare('DELETE FROM topics WHERE containerId = ?').run(id);
    }

    /**
     * Closes the database connection.
     */
    public static async close() {
        // node:sqlite throws when closing twice; better-sqlite3 ignored it.
        if (!this.db.isOpen) {
            return;
        }
        try {
            this.db.close();
            logger.info('Closed the database connection.');
        } catch (err: any) {
            logger.error(err.message);
        }
    }
}

// Call the init method to ensure the table is created when the class is loaded
DatabaseService.init();
