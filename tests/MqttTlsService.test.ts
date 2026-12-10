jest.mock("../src/services/LoggerService", () => ({
  __esModule: true, default: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import fs from "fs";
import os from "os";
import path from "path";
import tls from "tls";
import MqttTlsService, { MqttTlsConfigError } from "../src/services/MqttTlsService";
import logger from "../src/services/LoggerService";

const secure = (mqtt: Record<string, unknown> = {}) => ({ connectionUri: "mqtts://broker:8883", ...mqtt });

describe("MqttTlsService.getTlsOptions", () => {
  let dir: string;
  let caFile: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mqtt-tls-"));
    caFile = path.join(dir, "ca.pem");
    fs.writeFileSync(caFile, "PEM");
  });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  beforeEach(() => jest.clearAllMocks());

  it("verifies the broker certificate by default", () => {
    expect(MqttTlsService.getTlsOptions(secure()).rejectUnauthorized).toBe(true);
    expect(MqttTlsService.getTlsOptions(secure({ allowInvalidCerts: false })).rejectUnauthorized).toBe(true);
    expect(MqttTlsService.getTlsOptions(secure({ allowInvalidCerts: "false" })).rejectUnauthorized).toBe(true);
    expect(MqttTlsService.getTlsOptions({}).rejectUnauthorized).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("only skips verification when allowInvalidCerts is explicitly true", () => {
    expect(MqttTlsService.getTlsOptions(secure({ allowInvalidCerts: true })).rejectUnauthorized).toBe(false);
    expect(MqttTlsService.getTlsOptions(secure({ allowInvalidCerts: "true" })).rejectUnauthorized).toBe(false);
    expect(MqttTlsService.getTlsOptions(secure({ allowInvalidCerts: " TRUE " })).rejectUnauthorized).toBe(false);
  });

  it.each(["1", "yes", "on", "ture", 1])("keeps verification on and warns for the unrecognised value %p", (value) => {
    expect(MqttTlsService.getTlsOptions(secure({ allowInvalidCerts: value })).rejectUnauthorized).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`Unrecognised value '${value}'`));
  });

  it("trusts the certificate in caFile in addition to the built-in root CAs", () => {
    const opts = MqttTlsService.getTlsOptions(secure({ caFile }));
    expect(opts.rejectUnauthorized).toBe(true);
    expect(opts.ca).toEqual([...tls.rootCertificates, "PEM"]);
  });

  it("trims the caFile path and ignores a whitespace-only value", () => {
    expect(MqttTlsService.getTlsOptions(secure({ caFile: `  ${caFile} ` })).ca).toContain("PEM");
    expect(MqttTlsService.getTlsOptions(secure({ caFile: "   " })).ca).toBeUndefined();
  });

  it("reports an unreadable caFile with a clear error", () => {
    const missing = path.join(dir, "missing.pem");
    expect(() => MqttTlsService.getTlsOptions(secure({ caFile: missing }))).toThrow(MqttTlsConfigError);
    expect(() => MqttTlsService.getTlsOptions(secure({ caFile: missing }))).toThrow(
      new RegExp(`^Could not read MQTT caFile '${missing.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}': .*ENOENT`),
    );
  });

  it.each(["mqtt://broker:1883", "ws://broker:80", undefined])("does not read caFile for the non-TLS uri %p", (connectionUri) => {
    const readFileSync = jest.spyOn(fs, "readFileSync");
    try {
      const opts = MqttTlsService.getTlsOptions({ connectionUri, caFile: path.join(dir, "missing.pem"), serverName: "mqtt.home.lan" });
      expect(readFileSync).not.toHaveBeenCalled();
      expect(opts).toEqual({ rejectUnauthorized: true });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("ignored"));
    } finally {
      readFileSync.mockRestore();
    }
  });

  it.each(["mqtts://broker", "MQTTS://broker", "ssl://broker", "tls://broker", "wss://broker/mqtt"])("treats %p as a TLS connection", (connectionUri) => {
    expect(MqttTlsService.isSecureUri(connectionUri)).toBe(true);
    expect(MqttTlsService.getTlsOptions({ connectionUri, caFile }).ca).toContain("PEM");
  });

  it("verifies the certificate against serverName instead of the uri host", () => {
    const opts = MqttTlsService.getTlsOptions(secure({ connectionUri: "mqtts://192.168.1.10:8883", serverName: " mqtt.home.lan " }));
    expect(opts.servername).toBe("mqtt.home.lan");
    expect(opts.rejectUnauthorized).toBe(true);

    const cert = { subject: { CN: "mqtt.home.lan" }, subjectaltname: "DNS:mqtt.home.lan" } as tls.PeerCertificate;
    expect(opts.checkServerIdentity?.("192.168.1.10", cert)).toBeUndefined();

    const other = { subject: { CN: "other.lan" }, subjectaltname: "DNS:other.lan" } as tls.PeerCertificate;
    expect(opts.checkServerIdentity?.("192.168.1.10", other)).toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID", host: "mqtt.home.lan" });
  });

  it("leaves the server name alone when serverName is empty", () => {
    const opts = MqttTlsService.getTlsOptions(secure({ serverName: "  " }));
    expect(opts.servername).toBeUndefined();
    expect(opts.checkServerIdentity).toBeUndefined();
  });

  it("passes the TLS options to the WebSocket for wss://", () => {
    const opts = MqttTlsService.getTlsOptions({ connectionUri: "wss://192.168.1.10/mqtt", caFile, serverName: "mqtt.home.lan" });
    expect(opts.wsOptions).toEqual({
      rejectUnauthorized: true,
      ca: opts.ca,
      servername: "mqtt.home.lan",
      checkServerIdentity: opts.checkServerIdentity,
    });
    expect(MqttTlsService.getTlsOptions(secure()).wsOptions).toBeUndefined();
  });
});
