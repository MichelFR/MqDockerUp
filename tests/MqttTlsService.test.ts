import fs from "fs";
import os from "os";
import path from "path";
import MqttTlsService from "../src/services/MqttTlsService";

describe("MqttTlsService.getTlsOptions", () => {
  it("verifies the broker certificate by default", () => {
    expect(MqttTlsService.getTlsOptions({}).rejectUnauthorized).toBe(true);
    expect(MqttTlsService.getTlsOptions({ allowInvalidCerts: false }).rejectUnauthorized).toBe(true);
  });

  it("only skips verification when allowInvalidCerts is explicitly true", () => {
    expect(MqttTlsService.getTlsOptions({ allowInvalidCerts: true }).rejectUnauthorized).toBe(false);
    expect(MqttTlsService.getTlsOptions({ allowInvalidCerts: "true" }).rejectUnauthorized).toBe(false);
  });

  it("trusts the certificate in caFile while keeping verification on", () => {
    const file = path.join(os.tmpdir(), `mqtt-ca-${process.pid}.pem`);
    fs.writeFileSync(file, "PEM");
    try {
      const opts = MqttTlsService.getTlsOptions({ caFile: file });
      expect(opts.rejectUnauthorized).toBe(true);
      expect(opts.ca?.toString()).toBe("PEM");
    } finally {
      fs.unlinkSync(file);
    }
  });
});
