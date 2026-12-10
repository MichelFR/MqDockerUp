import fs from "fs";
import tls, { PeerCertificate } from "tls";
import logger from "./LoggerService";

/** URI schemes for which mqtt.js opens a TLS connection. */
const SECURE_PROTOCOLS = ["mqtts", "ssl", "tls", "wss"];

export interface MqttTlsOptions {
  rejectUnauthorized: boolean;
  ca?: string[];
  servername?: string;
  checkServerIdentity?: (hostname: string, cert: PeerCertificate) => Error | undefined;
  /**
   * mqtt.js only forwards some TLS options to the WebSocket, so wss:// gets
   * them here as well. `ws` hands them to `tls.connect` unchanged (its typings
   * describe a different `checkServerIdentity` signature, hence the loose type).
   */
  wsOptions?: Record<string, any>;
}

/** Thrown when the TLS settings cannot be turned into connection options, e.g. an unreadable caFile. */
export class MqttTlsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MqttTlsConfigError";
  }
}

/**
 * TLS options for the MQTT client (only relevant for mqtts:// / wss:// URIs).
 * Certificate verification is on unless `allowInvalidCerts` is explicitly true.
 * A broker with a private CA or self-signed certificate can be trusted
 * safely by pointing `caFile` at its PEM certificate; `serverName` lets the
 * certificate be checked against a hostname when the broker is reached by IP.
 */
export default class MqttTlsService {
  /**
   * Whether the connection URI uses TLS (mqtts://, ssl://, tls:// or wss://).
   * @param connectionUri The configured `mqtt.connectionUri`
   */
  public static isSecureUri(connectionUri: unknown): boolean {
    const protocol = String(connectionUri ?? "").trim().split(":")[0].toLowerCase();
    return SECURE_PROTOCOLS.includes(protocol);
  }

  /**
   * Parses `allowInvalidCerts`. Only an explicit `true` disables verification;
   * anything unrecognised keeps it on and logs a warning.
   * @param value The configured value (boolean from YAML or string from the environment)
   */
  public static parseAllowInvalidCerts(value: unknown): boolean {
    if (value === undefined || value === null || typeof value === "boolean") {
      return value === true;
    }

    const normalized = String(value).trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false" || normalized === "") return false;

    logger.warn(`Unrecognised value '${value}' for mqtt.allowInvalidCerts/MQTT_ALLOWINVALIDCERTS (expected "true" or "false"). TLS certificate verification stays enabled.`);
    return false;
  }

  /**
   * Builds the TLS related options for `mqtt.connect`.
   * @param mqttConfig The `mqtt` section of the configuration
   * @throws {MqttTlsConfigError} If `caFile` is set for a TLS connection but cannot be read
   */
  public static getTlsOptions(mqttConfig: any): MqttTlsOptions {
    const options: MqttTlsOptions = {
      rejectUnauthorized: !MqttTlsService.parseAllowInvalidCerts(mqttConfig?.allowInvalidCerts),
    };

    const caFile = String(mqttConfig?.caFile ?? "").trim();
    const serverName = String(mqttConfig?.serverName ?? "").trim();

    if (!MqttTlsService.isSecureUri(mqttConfig?.connectionUri)) {
      if (caFile || serverName) {
        logger.warn("mqtt.caFile/mqtt.serverName are only used for TLS connections (mqtts:// or wss://) and are ignored for the configured connectionUri.");
      }
      return options;
    }

    if (caFile) {
      let pem: string;
      try {
        pem = fs.readFileSync(caFile, "utf8");
      } catch (error) {
        throw new MqttTlsConfigError(`Could not read MQTT caFile '${caFile}': ${error instanceof Error ? error.message : String(error)}`);
      }
      // `ca` replaces Node's built-in root CAs, so keep them next to the
      // configured certificate: publicly signed brokers keep working and
      // caFile does not need to contain the full chain up to a public root.
      options.ca = [...tls.rootCertificates, pem];
    }

    if (serverName) {
      options.servername = serverName;
      // Verify the certificate against the configured name instead of the
      // host in connectionUri (e.g. an IP address), keeping full verification.
      options.checkServerIdentity = (_hostname, cert) => tls.checkServerIdentity(serverName, cert);
    }

    if (String(mqttConfig.connectionUri).trim().toLowerCase().startsWith("wss:")) {
      options.wsOptions = { ...options };
    }

    return options;
  }
}
