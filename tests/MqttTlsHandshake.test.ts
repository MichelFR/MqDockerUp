jest.mock("../src/services/LoggerService", () => ({
  __esModule: true, default: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { spawnSync } from "child_process";
import fs from "fs";
import https from "https";
import { AddressInfo } from "net";
import os from "os";
import path from "path";
import tls from "tls";
import * as mqtt from "mqtt";
import MqttTlsService from "../src/services/MqttTlsService";

/**
 * Real TLS handshakes between mqtt.js (configured through MqttTlsService) and a
 * throwaway local server presenting a self-signed certificate that is issued
 * for a hostname only, like a typical self-signed Mosquitto broker reached by IP.
 */
const CERT_HOSTNAME = "mqtt.test.local";
const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;

type Outcome = { connected: true } | { connected: false; code: string };

(hasOpenssl ? describe : describe.skip)("MQTT TLS handshake against a self-signed broker", () => {
  let dir: string;
  let caFile: string;
  let key: Buffer;
  let cert: Buffer;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mqtt-tls-handshake-"));
    const keyFile = path.join(dir, "key.pem");
    caFile = path.join(dir, "cert.pem");
    const result = spawnSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-keyout", keyFile, "-out", caFile,
      "-subj", `/CN=${CERT_HOSTNAME}`,
      "-addext", `subjectAltName=DNS:${CERT_HOSTNAME}`,
    ]);
    if (result.status !== 0) {
      throw new Error(`openssl failed: ${result.stderr.toString()}`);
    }
    key = fs.readFileSync(keyFile);
    cert = fs.readFileSync(caFile);
  });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  /**
   * Connects mqtt.js to a local TLS server. The connection counts as accepted
   * once the client sends its first MQTT packet (CONNECT), which mqtt.js only
   * does after the certificate passed verification.
   */
  async function connect(mqttConfig: Record<string, unknown>): Promise<Outcome> {
    const server = tls.createServer({ key, cert });
    const received = new Promise<Outcome>((resolve) => {
      server.on("secureConnection", (socket) => {
        socket.once("data", (data) => resolve(data[0] === 0x10 ? { connected: true } : { connected: false, code: "UNEXPECTED_DATA" }));
        socket.on("error", () => undefined);
      });
    });
    server.on("tlsClientError", () => undefined);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    const connectionUri = `mqtts://127.0.0.1:${port}`;
    const client = mqtt.connect(connectionUri, {
      reconnectPeriod: 0,
      connectTimeout: 5000,
      ...MqttTlsService.getTlsOptions({ connectionUri, ...mqttConfig }),
    });
    const failed = new Promise<Outcome>((resolve) => {
      client.on("error", (error: any) => resolve({ connected: false, code: error.code ?? error.message }));
    });

    try {
      return await Promise.race([received, failed]);
    } finally {
      client.end(true);
      server.close();
    }
  }

  it("rejects the self-signed certificate by default", async () => {
    expect(await connect({})).toEqual({ connected: false, code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
  });

  it("rejects a trusted certificate that does not match the IP in connectionUri", async () => {
    expect(await connect({ caFile })).toEqual({ connected: false, code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  });

  it("accepts the trusted certificate when serverName matches it", async () => {
    expect(await connect({ caFile, serverName: CERT_HOSTNAME })).toEqual({ connected: true });
  });

  it("still verifies the hostname against a mismatching serverName", async () => {
    expect(await connect({ caFile, serverName: "other.test.local" })).toEqual({ connected: false, code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  });

  it("does not let serverName bypass the trust check", async () => {
    expect(await connect({ serverName: CERT_HOSTNAME })).toEqual({ connected: false, code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
  });

  it("accepts any certificate only when allowInvalidCerts is true", async () => {
    expect(await connect({ allowInvalidCerts: "true" })).toEqual({ connected: true });
  });

  it("applies caFile and serverName to wss:// connections", async () => {
    const run = async (mqttConfig: Record<string, unknown>): Promise<Outcome> => {
      const server = https.createServer({ key, cert });
      const upgraded = new Promise<Outcome>((resolve) => {
        server.on("upgrade", (_request, socket) => {
          resolve({ connected: true });
          socket.destroy();
        });
      });
      server.on("tlsClientError", () => undefined);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;

      const connectionUri = `wss://127.0.0.1:${port}/mqtt`;
      const client = mqtt.connect(connectionUri, {
        reconnectPeriod: 0,
        connectTimeout: 5000,
        ...MqttTlsService.getTlsOptions({ connectionUri, ...mqttConfig }),
      });
      const failed = new Promise<Outcome>((resolve) => {
        client.on("error", (error: any) => resolve({ connected: false, code: error.code ?? error.message }));
      });

      try {
        return await Promise.race([upgraded, failed]);
      } finally {
        client.end(true);
        server.closeAllConnections();
        server.close();
      }
    };

    expect(await run({ caFile })).toEqual({ connected: false, code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    expect(await run({ caFile, serverName: CERT_HOSTNAME })).toEqual({ connected: true });
  });
});
