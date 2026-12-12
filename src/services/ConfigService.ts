import yaml from "yaml";
import fs from "fs";
import logger from "./LoggerService";

/**
 * ConfigService class that provides access to the application configuration settings.
 */
export default class ConfigService {


  /**
   * Attempts to automatically parse the given value as a boolean or number.
   * If the value cannot be parsed as either, the original value is returned.
   * @param value The value to parse.
   * @returns The parsed value, or the original value if parsing failed.
   */
  public static autoParseEnvVariable(value: string | any): boolean | number | string | undefined | any {
    if (value === undefined) return undefined;

    if (typeof value === "string") {
      // Attempt to convert to boolean
      if (value.toLowerCase() === 'true') return true;
      if (value.toLowerCase() === 'false') return false;
  
      // Attempt to convert to number
      const numberValue = Number(value);
      if (!isNaN(numberValue)) return numberValue;
    }

    // If none of the above work, return the original string
    return value;
  }


  /**
   * Gets the configuration settings.
   * @returns {any} The merged configuration settings.
   */
  public static getConfig(): any {
    try {
      // Define the default values
      const defaults = {
        main: {
          interval: "", // Deprecated in next version in favor of containerCheckInterval
          imageUpdateInterval: "",
          containerCheckInterval: "5m",
          containerCheckOnChanges: true,
          updateCheckInterval: "",
          prefix: "",
          selfUpdateTimeout: 600, // Seconds the replacement may take to become ready during a self-update
        },
        mqtt: {
          connectionUri: "mqtt://localhost:1883",
          topic: "mqdockerup",
          discoveryPrefix: "homeassistant",
          suggestedArea: "Docker",
          clientId: "mqdockerup",
          username: "ha",
          password: "",
          connectTimeout: 60,
          protocolVersion: 5,
          maxReconnectDelay: 300, // Maximum reconnect delay in seconds
          allowInvalidCerts: false, // Opt out of TLS certificate verification for mqtts:// brokers
          caFile: "", // PEM file of the CA/self-signed certificate to trust
          serverName: "", // Hostname to verify the broker certificate against (e.g. when connecting by IP)
        },
        accessTokens: {
          dockerhub: "",
          github: "",
        },
        ignore: {
          containers: "",
          updates: ""
        },
        monitor: {
          containers: "",
          updates: ""
        },
        logs: {
          level: "info"
        }
      };

      // An empty config.yaml parses to null; a section may be missing or empty.
      const config = yaml.parse(fs.readFileSync("config.yaml", "utf8")) ?? {};
      const hasMqttSection = config.mqtt != null;
      for (const section of Object.keys(defaults)) {
        config[section] = config[section] ?? {};
      }

      // Override the values with the environment variables (env wins over config.yaml)
      const envPrefixes: Record<string, string> = {
        main: "MAIN",
        mqtt: "MQTT",
        accessTokens: "ACCESSTOKENS",
        ignore: "IGNORE",
        monitor: "MONITOR",
        logs: "LOGS",
      };
      for (const [section, prefix] of Object.entries(envPrefixes)) {
        for (const key of Object.keys((defaults as any)[section])) {
          const envKey = process.env[`${prefix}_${key.toUpperCase()}`];
          if (envKey !== undefined) {
            config[section][key] = envKey;
          }
        }
      }

      // #region "Deprecation Messages"
      // Checked before the defaults are merged in, so only values the user set count.

      if (config.main["interval"] !== undefined) {
        logger.warn("The property `main.interval` is deprecated, please use `main.containerCheckInterval` instead.");
        if (config.main["containerCheckInterval"] === undefined) {
          config.main["containerCheckInterval"] = config.main["interval"];
        }

      }

      if (config.main["imageUpdateInterval"] !== undefined) {
        logger.warn("The property `main.imageUpdateInterval` is deprecated, please use `main.updateCheckInterval` instead.");
        if (config.main["updateCheckInterval"] === undefined) {
          config.main["updateCheckInterval"] = config.main["imageUpdateInterval"];
        }

      }

      if (config.mqtt.haLegacy !== undefined || process.env.MQTT_HALEGACY !== undefined) {
        logger.warn("The property `mqtt.haLegacy`/`MQTT_HALEGACY` was removed in v2.2.0 and is ignored. The update entity always uses the Home Assistant 2024.11+ format.");
        delete config.mqtt.haLegacy;
      }

      // #endregion "Deprecation"

      // Merge every section per key (defaults < config.yaml < env), so a partial
      // section keeps the defaults of the keys it leaves out. Empty (null) values
      // in config.yaml (`username:`) mean "empty", not the default, so for
      // example an empty username still connects anonymously.
      // Keys that cannot meaningfully be empty fall back to their default instead.
      const requiredKeys = ["mqtt.connectionUri", "mqtt.topic", "mqtt.discoveryPrefix"];
      // The broker identity stays as it was before per-key defaults: inside an
      // mqtt section that leaves them out, a missing clientId still means a
      // random client ID and a missing username/password still means anonymous.
      // Defaulting them to "mqdockerup"/"ha" would make several instances kick
      // each other off the broker, or send a username the broker rejects.
      const identityKeys = hasMqttSection ? ["clientId", "username", "password"] : [];
      for (const [section, values] of Object.entries(defaults)) {
        const merged: Record<string, any> = { ...values };
        if (section === "mqtt") {
          for (const key of identityKeys) delete merged[key];
        }
        for (const [key, value] of Object.entries(config[section])) {
          if ((value === null || value === "") && requiredKeys.includes(`${section}.${key}`)) {
            continue;
          } else if (value === null) {
            merged[key] = typeof (values as any)[key] === "string" ? "" : (values as any)[key];
          } else if (value !== undefined) {
            merged[key] = value;
          }
        }
        config[section] = merged;
      }

      // Sync intervals if updateCheckInterval is empty
      if (config.main["updateCheckInterval"] === undefined || config.main["updateCheckInterval"] == "") {
        config.main["updateCheckInterval"] = config.main["containerCheckInterval"];
      }

      return config;
    } catch (e) {
      logger.error(e);
    }
  }
}
