import logger from "../services/LoggerService";
import { ImageRegistryAdapter, RegistryLocation } from "./ImageRegistryAdapter";
import { parseImageReference } from "../utils/imageReference";

export class LscrAdapter extends ImageRegistryAdapter {
    private static readonly DOCKER_API_URL = 'https://hub.docker.com/v2/repositories';
    private static readonly REGISTRY_API_URL = 'https://registry-1.docker.io/v2';
    private tag: string;

    constructor(image: string, tag: string = 'latest', accessToken?: string) {
        super(image, accessToken);
        this.tag = tag;
    }

    static get displayName() {
        return 'LinuxServer.io';
    }

    static canHandleImage(image: string): boolean {
        try {
            const url = new URL(`https://${image}`);
            const host = url.hostname;
            // check if the host is exactly 'lcsr.io'
            const isLcsrIo = host === 'lscr.io';

            return isLcsrIo;
        } catch (error) {
            // if the image string is not a valid URL, it's not a LinuxServer.io image
            return false;
        }
    }

    private getImageUrl(): string {
        const image = parseImageReference(this.image).repository;

        return `${LscrAdapter.DOCKER_API_URL}/${image}/tags?name=${this.tag}`;
    }

    async checkForNewDigest(): Promise<{ newDigest: string; }> {
        try {
            let response = await this.http.get(this.getImageUrl());
            let newDigest = null;

            let images = response.data.results[0].images;
            if (images && images.length > 0) {
                newDigest = response.data.results[0].digest.split(":")[1];
            } else {
                logger.error("No Images found");
                logger.error(response);
            }

            return { newDigest };
        } catch (error) {
            logger.error(`Failed to check for new lscr.io image digest: ${error}`);
            throw error;
        }
    }

    protected getRegistryLocation(): RegistryLocation {
        // lscr.io redirects to Docker Hub's registry, which also hosts the images
        return { baseUrl: LscrAdapter.REGISTRY_API_URL, repoPath: parseImageReference(this.image).repository };
    }

    protected getRegistryAuthHeaders(location: RegistryLocation): Promise<Record<string, string>> {
        return this.getDockerHubAuthHeaders(location);
    }
}
