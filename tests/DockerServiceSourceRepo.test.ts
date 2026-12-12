jest.mock("../src/index", () => ({
  mqttClient: { publish: jest.fn(), on: jest.fn(), end: jest.fn() },
}));

import DockerService from "../src/services/DockerService";
import logger from "../src/services/LoggerService";
import { FetchMock, emptyResponse, fetchCalls, jsonResponse, mockFetch } from "./helpers/fetchMock";

describe("DockerService.getSourceRepo", () => {
  const realDocker = DockerService.docker;
  let inspect: jest.Mock;
  let fetchMock: FetchMock;

  beforeEach(() => {
    jest.clearAllMocks();
    fetchMock = mockFetch();
    DockerService.SourceUrlCache.clear();
    inspect = jest.fn();
    DockerService.docker = { getImage: jest.fn().mockReturnValue({ inspect }) } as any;
  });

  afterEach(() => {
    DockerService.docker = realDocker;
    jest.restoreAllMocks();
  });

  test("uses the OCI source label without asking Docker Hub", async () => {
    inspect.mockResolvedValue({ Config: { Labels: { "org.opencontainers.image.source": "https://github.com/acme/app" } } });

    expect(await DockerService.getSourceRepo("acme/app", "latest")).toBe("https://github.com/acme/app");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("caches a miss so Docker Hub is only asked once per image", async () => {
    inspect.mockResolvedValue({ Config: { Labels: {} } });
    fetchMock.mockImplementation(async () => emptyResponse(404));
    const infoSpy = jest.spyOn(logger, "info").mockImplementation(() => logger);
    const errorSpy = jest.spyOn(logger, "error").mockImplementation(() => logger);

    expect(await DockerService.getSourceRepo("acme/app", "latest")).toBeNull();
    expect(await DockerService.getSourceRepo("acme/app", "latest")).toBeNull();
    expect(await DockerService.getSourceRepo("acme/app", "latest")).toBeNull();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchCalls(fetchMock)[0].url).toBe("https://hub.docker.com/v2/repositories/acme/app");
    // A 404 is an expected miss, not an API error
    expect(infoSpy).toHaveBeenCalledWith("Repository not found: acme/app");
    expect(errorSpy).not.toHaveBeenCalledWith("Error accessing Docker Hub API:", expect.anything());
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["docker.io/nginx", "library/nginx"],
    ["index.docker.io/nginx", "library/nginx"],
    ["nginx", "library/nginx"],
    ["docker.io/acme/app", "acme/app"],
  ])("asks Docker Hub for the repository of %s (#107)", async (image, repository) => {
    inspect.mockResolvedValue({ Config: { Labels: {} } });
    fetchMock.mockImplementation(async () => emptyResponse(404));
    jest.spyOn(logger, "info").mockImplementation(() => logger);

    expect(await DockerService.getSourceRepo(image, "latest")).toBeNull();
    expect(fetchCalls(fetchMock)[0].url).toBe(`https://hub.docker.com/v2/repositories/${repository}`);
  });

  test("does not ask Docker Hub about images from other registries", async () => {
    inspect.mockResolvedValue({ Config: { Labels: {} } });

    expect(await DockerService.getSourceRepo("ghcr.io/acme/app", "latest")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("reads the source label from the given local image", async () => {
    inspect.mockResolvedValue({ Config: { Labels: { "org.opencontainers.image.source": "https://github.com/acme/app" } } });

    expect(await DockerService.getSourceRepo("acme/app", "1.0", "sha256:local")).toBe("https://github.com/acme/app");
    expect(DockerService.docker.getImage).toHaveBeenCalledWith("sha256:local");
  });

  test("caches a Docker Hub hit", async () => {
    inspect.mockResolvedValue({ Config: { Labels: {} } });
    fetchMock.mockImplementation(async () => jsonResponse({ full_description: "Source code on [GitHub](https://github.com/acme/app), enjoy" }));

    const first = await DockerService.getSourceRepo("acme/app", "latest");
    const second = await DockerService.getSourceRepo("acme/app", "latest");

    expect(first).toBe("https://github.com/acme/app");
    expect(second).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("survives a network error without a response object", async () => {
    inspect.mockResolvedValue({ Config: { Labels: {} } });
    fetchMock.mockRejectedValue(new TypeError("fetch failed", { cause: new Error("ECONNRESET") }));
    const errorSpy = jest.spyOn(logger, "error").mockImplementation(() => logger);

    await expect(DockerService.getSourceRepo("acme/app", "latest")).resolves.toBeNull();
    expect(errorSpy).toHaveBeenCalledWith("Error accessing Docker Hub API:", expect.objectContaining({ name: "TypeError", message: "fetch failed: ECONNRESET" }));
  });

  test("treats other HTTP errors as Docker Hub API errors", async () => {
    inspect.mockResolvedValue({ Config: { Labels: {} } });
    fetchMock.mockImplementation(async () => jsonResponse({ message: "busy" }, { status: 503 }));
    const errorSpy = jest.spyOn(logger, "error").mockImplementation(() => logger);

    await expect(DockerService.getSourceRepo("acme/app", "latest")).resolves.toBeNull();
    expect(errorSpy).toHaveBeenCalledWith("Error accessing Docker Hub API:", expect.objectContaining({ status: 503 }));
  });
});
