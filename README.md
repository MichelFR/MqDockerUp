<!-- ![DALL·E 2023-10-17 21 46 04 - Vector concept featuring the MQTT and Docker logos as puzzle pieces fitting together  Lines or arrows indicate the flow of data and updates between th](https://github.com/MichelFR/MqDockerUp/assets/7061122/e0d28e1c-5478-4b99-a885-1f7298876956) -->
<center><img alt="image" src="https://github.com/user-attachments/assets/cb264d67-7d72-4527-9a27-4599a6f9d1c2"></center>

<br>

[![Create Release](https://github.com/MichelFR/MqDockerUp/actions/workflows/create-release.yaml/badge.svg?branch=main)](https://github.com/MichelFR/MqDockerUp/actions/workflows/create-release.yaml)

# MqDockerUp
MqDockerUp is a tool that allows you to monitor and update your docker containers using MQTT and homeassistant. It can publish information about your containers, such as name, status, image, ports, etc., to an MQTT broker, and create or update corresponding entities in homeassistant. You can also send commands to start, stop, pause, unpause, restart, or remove your containers via MQTT or homeassistant. It even creates update entities in Homeassistant to make it easy to update your running containers. MqDockerUp is easy to set up and configure, and supports multiple platforms and architectures. With MqDockerUp, you can have a unified and convenient way to manage your docker containers from anywhere.

## How it works

MqDockerUp uses various Docker Registry APIs (DockerHub/GHCR/LSCR) to get information about containers and images. It then makes a request to the Docker Hub API to get information about the latest image tags. If there is a new version, it will publish the change to a specified MQTT broker.

When a container is updated, it is recreated with the same settings, volumes (including anonymous ones) and networks, and picks up the new image's defaults (command, entrypoint, environment, labels, ...) wherever you did not override them. Containers whose image is pinned by digest (e.g. `postgres:16@sha256:...`) are always reported as up to date and are not updated; change the image reference to update them.

## How to use

### Standalone application

Requires Node.js 26 or newer (SQLite and HTTP use Node's built-in `node:sqlite` and `fetch`).

1. Clone the repository and install dependencies with `npm ci`.
2. Change the `config.yaml` file with your desired configuration.
3. Build the project with `npm run build`.
4. Run the project with `npm run start` (runs `node --enable-source-maps dist/index.js`, so stack traces point at the TypeScript sources).

Registry requests use Node's built-in `fetch`, which ignores `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` unless `NODE_USE_ENV_PROXY=1` is set as well (also in Docker: add it next to your proxy variables). The Docker socket connection is never proxied. `fetch` also refuses the ports on the Fetch standard's block list (for example 6000 or 10080), so pull progress for an image from a private registry on such a port has no layer sizes and is shown as indeterminate.

For development, `npm run typecheck` type-checks the sources and tests and `npx jest` runs the tests.

### Docker
 * [`Docker run`](#run)
 * [`Docker Compose/Docker-compose`](#compose)

The image runs `node --enable-source-maps dist/index.js` directly under [tini](https://github.com/krallin/tini) (`ENTRYPOINT ["/sbin/tini", "--"]`), so no `init: true`/`--init` is needed and `docker stop` shuts MqDockerUp down gracefully. It contains only the compiled app and its production dependencies. Containers created from older images (which started through `npm run start`) switch to the new command automatically on a [self-update](#self-update) unless you overrode the command or entrypoint yourself.

#### Notable Path/`Binds`/`Volumes`
  * Path required to access the docker API: `/var/run/docker.sock:/var/run/docker.sock` 
  * Path required to store the data (database.db): `your/path/data:/app/data/` 
  * Path required if you want to use yaml config: `your/path/config.yaml:/app/config.yaml`  

## Configuration

The configuration file `config.yaml` (`\app\config.yaml` in docker the container) contains the following sections:

### Main Configuration

The main configuration is specified in the `main` section of `config.yaml`:

|                     Name |     Environmental Variable     | Type     | Default | Description                                                                                                                                                                                                                           |
| -----------------------: | :---------------------------: | :------- | :-----: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `containerCheckInterval` | `MAIN_CONTAINERCHECKINTERVAL` | `string` | `"5m"`  | The interval at which container are checked and published/republished to the MQTT broker, must be in the format`[number][unit]`, where `[number]` is a positive integer and [`[unit]`](#unit).                                        |
| `containerCheckOnChanges` | `MAIN_CONTAINERCHECKONCHANGES` | `boolean` | `true` | Trigger a container check when Docker emits container lifecycle events (`create`, `start`, `stop`, `destroy`, etc.). Set to `false` to only use the interval check. Recommended for environments with many containers to reduce MQTT message traffic. |
|    `updateCheckInterval` |  `MAIN_UPDATECHECKINTERVAL`   | `string` |  `""`   | The interval at which updates are checked and published/republished to the MQTT broker, must be in the format`[number][unit]`, where `[number]` is a positive integer and [`[unit]`](#unit) <br> (same of containerCheckInterval if `""`). |
|                 `prefix` |         `MAIN_PREFIX`         | `string` |  `""`   | Parameter specifies a prefix to add to the MQTT topic when publishing updates. Enabling you to have multiple instances of MqDockerUp publishing to the same MQTT broker without conflicts.                                            |
|      `selfUpdateTimeout` |    `MAIN_SELFUPDATETIMEOUT`    |  `int`   |  `600`  | Seconds the new MqDockerUp container may take to become ready during a [self-update](#self-update) (1 to 3600). If it is not ready in time, the update is rolled back to the previous container. Increase it on slow hosts (e.g. ARM boards). |

> [!WARNING]
> **Breaking change in v2.2.0:** `mqtt.haLegacy`/`MQTT_HALEGACY` has been removed. The update entity now always uses the Home Assistant 2024.11+ format (`in_progress`/`update_percentage`). Home Assistant versions older than 2024.11 are no longer supported; the option is ignored with a warning if still set.

> [!WARNING] 
> If you upgrade from version 1.14.0 (or lower), some name are changed:
> * `main.interval`/`MAIN_INTERVAL` is now `main.containerCheckInterval`/`MAIN_CONTAINERCHECKINTERVAL`. 
> * `main.imageUpdateInterval`/`MAIN_IMAGEUPDATEINTERVAL`  is now `main.updateCheckInterval`/`MAIN_UPDATECHECKINTERVAL`. 



### <a name="self-update"></a>Self-update

MqDockerUp can update its own container from Home Assistant like any other container. This requires the Docker socket to be bind-mounted (`/var/run/docker.sock`) and the container must not use `--rm`/`AutoRemove`; persist `/app/data` so the database survives the replacement.

The update runs in a short-lived helper container (`mqdockerup-self-update-...`) that stops the current container, creates its replacement with the same settings and the new image's defaults, and waits up to `main.selfUpdateTimeout` seconds for it to connect to MQTT. If the replacement fails, the previous container is restored and Home Assistant offers the update again. A failed helper is kept for diagnosis (`docker logs <helper>`) and its log is also written to the restored MqDockerUp log; remove it with `docker rm` afterwards. A successful helper and the previous image are removed automatically.

### <a name="Unit"></a>`[Unit]`

|    __Unit__ |   `s`   |   `m`   |  `h`  | `d`  |  `w`  |
| ----------: | :-----: | :-----: | :---: | :--: | :---: |
| __Meaning__ | Seconds | Minutes | Hours | Days | Weeks |



### MQTT Configuration

The MQTT configuration is specified in the `mqtt` section of `config.yaml`:

|              Name | Environmental Variable  |   Type    |         Default         | Description                                                                                             |
| ----------------: | :--------------------: | :-------: | :---------------------: | :------------------------------------------------------------------------------------------------------ |
|   `connectionUri` |  `MQTT_CONNECTIONURI`  | `string`  | `mqtt://127.0.0.1:1883` | The URL of the MQTT broker to connect to.                                                               |
|           `topic` |      `MQTT_TOPIC`      | `string`  |      `mqdockerup`       | The MQTT topic to publish updates to.                                                                   |
| `discoveryPrefix` | `MQTT_DISCOVERYPREFIX` | `string`  |     `homeassistant`     | The Prefix chosen in HA as `discovery prefix` (change only if you changed it in HA)                     |
| `suggestedArea` | `MQTT_SUGGESTEDAREA` | `string`  |     `Docker`     | The Home Assistant suggested area to assign to created devices.                     |
|        `clientId` |    `MQTT_CLIENTID`     | `string`  |      `mqdockerup`       | The MQTT client ID to use when connecting to the broker.                                                |
|        `username` |    `MQTT_USERNAME`     | `string`  |          `ha`           | The username to use when connecting to the MQTT broker.                                                 |
|        `password` |    `MQTT_PASSWORD`     | `string`  |          `""`           | The password to use when connecting to the MQTT broker.                                                 |
|  `connectTimeout` | `MQTT_CONNECTTIMEOUT`  |   `int`   |          `60`           | The maximum time, in seconds, to wait for the broker to acknowledge the connection (CONNACK).                   |
| `protocolVersion` | `MQTT_PROTOCOLVERSION` |   `int`   |           `5`           | The MQTT protocol version to use when connecting to the broker.                                         |
| `maxReconnectDelay` | `MQTT_MAXRECONNECTDELAY` | `int` |          `300`          | The maximum time, in seconds, between reconnection attempts when disconnected from the MQTT broker.     |
| `caFile` | `MQTT_CAFILE` | `string` | `""` | Path to a PEM certificate (CA or the broker's self-signed certificate) to trust for `mqtts://`/`wss://` brokers, in addition to the public root CAs. Ignored for `mqtt://`/`ws://`. |
| `serverName` | `MQTT_SERVERNAME` | `string` | `""` | Hostname the broker certificate is verified against instead of the host in `connectionUri`, e.g. when connecting by IP to a broker whose certificate was issued for a hostname. |
| `allowInvalidCerts` | `MQTT_ALLOWINVALIDCERTS` | `boolean` | `false` | Skip TLS certificate verification for `mqtts://`/`wss://` brokers. Insecure: use only as a last resort, prefer `caFile`/`serverName`. Only `true` disables verification. |

> [!IMPORTANT]
> **Upgrade note (defaults per key):** a key left out of a section of `config.yaml` now takes its documented default, even when the section sets other keys. Before, a partial `mqtt` section dropped all its defaults (and published discovery under an `undefined/` prefix; recorded topics are cleaned up automatically on startup, leftover `undefined/#` retained topics can be deleted manually). An empty `connectionUri`, `topic` or `discoveryPrefix` also takes its default. Exception: `clientId`, `username` and `password` left out of an `mqtt` section keep their old behaviour (random client ID, anonymous login), so existing broker setups keep working.

> **Upgrade note (TLS):** the broker certificate is now verified by default for `mqtts://` and `wss://` connections. The certificate must be valid and match the host in `connectionUri` (or `serverName`, if set).
> - **Self-signed broker / private CA:** set `caFile` to the broker's certificate or the CA that issued it (PEM). Public root CAs stay trusted, so `caFile` only needs your own certificate(s), not a full chain up to a public root.
> - **Connecting by IP** (e.g. `mqtts://192.168.1.10:8883`) to a certificate issued for a hostname: additionally set `serverName` to that hostname (e.g. `mqtt.home.lan`). Verification stays fully enabled.
> - **Last resort:** `allowInvalidCerts: true` disables certificate verification completely, which allows man-in-the-middle attacks on your MQTT credentials.




### Access Tokens Configuration

The access tokens configuration is specified in the `accessTokens` section of `config.yaml`:

|        Name |  Environmental Variable   |   Type   | Default | Description                                                                                            |
| ----------: | :----------------------: | :------: | :-----: | :----------------------------------------------------------------------------------------------------- |
| `dockerhub` | `ACCESSTOKENS_DOCKERHUB` | `string` |  `""`   | The Dockerhub token, used to avoid the limitations of the DockerHub API _‼️Still Work In Progress_. |
|    `github` |  `ACCESSTOKENS_GITHUB`   | `string` |  `""`   | The Github token, used to manage images on GitHub (`ghcr.io`) _⚠️Needed for this type of images_.   |

> [!NOTE]
>**To setup GitHub access token:**
>
>Setup a [Fine-grained personal access token](https://github.com/settings/personal-access-tokens) with the following permissions:
> - Repository Access -> All repositories
> - Repository Permissions (Read-Only):
>   - Commit Statuses
>   - Contents
>   - Merge queues
>   - Metadata
>   - Pull requests

### Ignore Configuration

The ignore configuration is specified in the `ignore` section of `config.yaml`:

|         Name | Environmental Variable |   Type   | Default | Description                                                                                                         |
| -----------: | :-------------------: | :------: | :-----: | :------------------------------------------------------------------------------------------------------------------ |
| `containers` |  `IGNORE_CONTAINERS`  | `string` |  `""`   | A comma separated list of container to be ignored in the check, or `*` to ignore all containers .                   |
|    `updates` |   `IGNORE_UPDATES`    | `string` |  `""`   | A comma separated list of container which updates should be ignored in the check, or `*` to ignore all containers . |

### Monitor (Whitelist) Configuration

The monitor configuration is specified in the `monitor` section of `config.yaml`. It is the inverse of the ignore configuration: when set, **only** the listed containers are monitored and every other container is ignored. This is handy when you want to track just a few of your containers instead of denylisting all the others.

Leave a value empty (the default) or set it to `*` to monitor all containers. An explicit ignore (via the `ignore` config or an `mqdockerup.ignore_*` label) always takes precedence over the whitelist. Container names are matched exactly.

|         Name | Environmental Variable |   Type   | Default | Description                                                                                                                       |
| -----------: | :-------------------: | :------: | :-----: | :-------------------------------------------------------------------------------------------------------------------------------- |
| `containers` |  `MONITOR_CONTAINERS`  | `string` |  `""`   | A comma separated list of the only containers to be monitored. Empty or `*` monitors all containers.                              |
|    `updates` |   `MONITOR_UPDATES`    | `string` |  `""`   | A comma separated list of the only containers whose updates should be checked. Empty or `*` checks updates for all containers.    |

### Logs Configuration

The ignore configuration is specified in the `logs` section of `config.yaml`:

|    Name | Environmental Variable |   Type   | Default  | Description                                                                                                     |
| ------: | :-------------------: | :------: | :------: | :-------------------------------------------------------------------------------------------------------------- |
| `level` |     `LOGS_LEVEL`      | `string` | `"info"` | Choose the maximum level of logs to show, in order `error`, `warn`, `info`, `http`, `verbose`, `debug`, `silly` |



## Config Examples

### <a name="yaml"></a> `config.yaml`
Here some examples with all config defaults:
```yaml
main:
  containerCheckInterval: "5m"
  containerCheckOnChanges: true
  updateCheckInterval: ""
  prefix: ""
  selfUpdateTimeout: 600
mqtt:
  connectionUri: "mqtt://127.0.0.1:1883"
  topic: "mqdockerup"
  discoveryPrefix: "homeassistant"
  suggestedArea: "Docker"
  clientId: "mqdockerup"
  username: "ha"
  password: "12345678"
  connectTimeout: 60
  protocolVersion: 5
  maxReconnectDelay: 300
  caFile: ""
  serverName: ""
  allowInvalidCerts: false
accessTokens:
  dockerhub: "" 
  github: ""
ignore:
  containers: "some,container"
  updates: "other,container"
monitor:
  containers: ""
  updates: ""
logs:
  level: "info"
```
You can also use environment variables to override the values in the config file. The environment variables must have the same name as the config keys, but in uppercase and with underscores instead of dots.
For example, to override the `mqtt.connectionUri` value, you can set the `MQTT_CONNECTIONURI` environment variable. 
Here some examples with all variables defaults:

### <a name="run"></a>Docker run

```bash
docker run -d \
  --restart always \
  --name mqdockerup \
  -e MAIN_CONTAINERCHECKINTERVAL="5m" \
  -e MAIN_CONTAINERCHECKONCHANGES=true \
  -e MAIN_UPDATECHECKINTERVAL="" \
  -e MAIN_PREFIX="" \
  -e MAIN_SELFUPDATETIMEOUT=600 \
  -e MQTT_CONNECTIONURI="mqtt://127.0.0.1:1883" \
  -e MQTT_TOPIC="mqdockerup" \
  -e MQTT_DISCOVERYPREFIX="homeassistant" \
  -e MQTT_SUGGESTEDAREA="Docker" \
  -e MQTT_CLIENTID="mqdockerup" \
  -e MQTT_USERNAME="ha" \
  -e MQTT_PASSWORD="" \
  -e MQTT_CONNECTTIMEOUT=60 \
  -e MQTT_PROTOCOLVERSION=5 \
  -e MQTT_MAXRECONNECTDELAY=300 \
  -e MQTT_CAFILE="" \
  -e MQTT_SERVERNAME="" \
  -e MQTT_ALLOWINVALIDCERTS=false \
  -e ACCESSTOKENS_DOCKERHUB="" \
  -e ACCESSTOKENS_GITHUB="" \
  -e IGNORE_CONTAINERS="" \
  -e IGNORE_UPDATES="" \
  -e MONITOR_CONTAINERS="" \
  -e MONITOR_UPDATES="" \
  -e LOGS_LEVEL="info" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v your/path/data:/app/data/ \
  -v your/path/config.yaml:/app/config.yaml \
  micrib/mqdockerup:latest
```

### <a name="compose"></a>Docker Compose

```yaml
services:
  mqdockerup:
    image: micrib/mqdockerup:latest
    container_name: mqdockerup
    hostname: mqdockerup
    restart: always
    environment:
      MAIN_CONTAINERCHECKINTERVAL: "5m"
      MAIN_CONTAINERCHECKONCHANGES: true
      MAIN_UPDATECHECKINTERVAL: ""
      MAIN_PREFIX: ""
      MAIN_SELFUPDATETIMEOUT: 600
      MQTT_CONNECTIONURI: "mqtt://127.0.0.1:1883"
      MQTT_TOPIC: "mqdockerup"
      MQTT_DISCOVERYPREFIX: "homeassistant"
      MQTT_SUGGESTEDAREA: "Docker"
      MQTT_CLIENTID: "mqdockerup"
      MQTT_USERNAME: "ha"
      MQTT_PASSWORD: ""
      MQTT_CONNECTTIMEOUT: 60
      MQTT_PROTOCOLVERSION: 5
      MQTT_MAXRECONNECTDELAY: 300
      MQTT_CAFILE: ""
      MQTT_SERVERNAME: ""
      MQTT_ALLOWINVALIDCERTS: false
      ACCESSTOKENS_DOCKERHUB: ""
      ACCESSTOKENS_GITHUB: ""
      IGNORE_CONTAINERS: ""
      IGNORE_UPDATES: ""
      MONITOR_CONTAINERS: ""
      MONITOR_UPDATES: ""
      LOGS_LEVEL: "info"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - your/path/data:/app/data/ 
      - your/path/config.yaml:/app/config.yaml 
```

## Labels

You can use some of these labels on individual containers to apply to them the effect written in the description.


|                           Name |   Type    | Default  | Description                                                                               |
| -----------------------------: | :-------: | :------: | :---------------------------------------------------------------------------------------- |
|  `mqdockerup.ignore_container` | `boolean` | Optional | `true` to ignore the container that have this label, `false` to not ignore                |
|    `mqdockerup.ignore_updates` | `boolean` | Optional | `true` to ignore the updates of the container that have this label, `false` to not ignore |
|  `mqdockerup.monitor_container` | `boolean` | Optional | `true` to monitor this container when a whitelist (`MONITOR_CONTAINERS`) is active, regardless of the list |
|    `mqdockerup.monitor_updates` | `boolean` | Optional | `true` to check this container's updates when a whitelist (`MONITOR_UPDATES`) is active, regardless of the list |


## Screenshots

![image](https://github.com/user-attachments/assets/f6f78bdb-4f7d-4080-8588-63fdaafa1e51)
<img width="600" alt="image" src="https://user-images.githubusercontent.com/7061122/221386530-d5168c26-8ead-4418-9ab4-84ad6ff91ba9.png">

## Contribute

This project is open source and contributions are welcome. If you have any ideas or suggestions, please open an issue or a pull request.
