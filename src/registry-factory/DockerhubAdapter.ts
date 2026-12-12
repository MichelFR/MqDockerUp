import logger from "../services/LoggerService";
import { ImageRegistryAdapter, RegistryLocation } from "./ImageRegistryAdapter";
import { dockerHubRepository, isDockerHubImage } from "../utils/imageReference";

export class DockerhubAdapter extends ImageRegistryAdapter {
    private static readonly DOCKER_API_URL = 'https://hub.docker.com/v2/repositories';
    private static readonly REGISTRY_API_URL = 'https://registry-1.docker.io/v2';
    private tag: string;

    constructor(image: string, tag: string = 'latest', accessToken?: string) {
        super(image, accessToken);
        this.tag = tag;
    }

    static get displayName() {
        return 'DockerHub';
    }

    static canHandleImage(image: string): boolean {
        return isDockerHubImage(image);
    }

    private getImageUrl(): string {
        return `${DockerhubAdapter.DOCKER_API_URL}/${dockerHubRepository(this.image)}/tags/${this.tag}`;
    }
    
    async checkForNewDigest(): Promise<{ newDigest: string; }> {
        try {
            let response = await this.http.get(this.getImageUrl());
            let newDigest = null;

            let images = response.data.images;
            if (images && images.length > 0) {
                newDigest = response.data.digest.split(":")[1];
            } else {
                logger.error("No Images found");
                logger.error(response);
            }

            return { newDigest};
        } catch (error) {
            logger.error(`Failed to check for new Docker image digest: ${error}`);
            logger.warn(`This might be a locally generated image. To prevent similar issues, exclude it from future MqDockerUp checks (see docs)`);
            throw error;
        }
    }

    protected getRegistryLocation(): RegistryLocation {
        return { baseUrl: DockerhubAdapter.REGISTRY_API_URL, repoPath: dockerHubRepository(this.image) };
    }

    protected getRegistryAuthHeaders(location: RegistryLocation): Promise<Record<string, string>> {
        return this.getDockerHubAuthHeaders(location);
    }
}
