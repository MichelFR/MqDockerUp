import fs from "fs";

/**
 * TLS options for the MQTT client (only relevant for mqtts:// / wss:// URIs).
 * Certificate verification is on unless `allowInvalidCerts` is explicitly true.
 * A broker with a private CA or self-signed certificate can be trusted
 * safely by pointing `caFile` at its PEM certificate.
 */
export default class MqttTlsService {
  public static getTlsOptions(mqttConfig: any): { rejectUnauthorized: boolean; ca?: Buffer } {
    const allowInvalid = String(mqttConfig?.allowInvalidCerts ?? "false").toLowerCase() === "true";
    const caFile = mqttConfig?.caFile;
    return {
      rejectUnauthorized: !allowInvalid,
      ...(caFile ? { ca: fs.readFileSync(caFile) } : {}),
    };
  }
}
